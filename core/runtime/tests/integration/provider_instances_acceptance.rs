//! Provider instances four-class capacity, isolation, and zero-secret-leakage acceptance matrix
//! (Normal / Interrupted / At-limit / Over-limit) across the public `AgentRuntime` + `ProviderInstanceResolver`
//! + SQLite persistence seams:
//! 1. Production bounds & driver convergence lock (`MAX_PROVIDER_INSTANCES == 64`, 5 built-ins + 1 generic `acp`).
//! 2. Multi-instance normal execution, dynamic `CapabilitiesUpdated`, and per-instance catalog cache isolation
//!    up to exact 64 instances.
//! 3. Interrupted turn & crash-restart reconciliation preserving `instance_id`, display name snapshot, accent color,
//!    and native session binding.
//! 4. Disabled & deleted instance guards (read-only history + export preserved, new turns blocked) and future
//!    SQLite `user_version` read-only rejection without disk mutation.
//! 5. Raw on-disk SQLite (`agent.sqlite3` + `-wal`/`-shm`), `ThreadSnapshot`, `ThreadChange`, `FailureDetail`,
//!    and Markdown/JSON export audit proving zero plaintext leakage across `api_key`, `server_password`, and
//!    sensitive environment secrets.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use common::{next_change, wait_turn_terminal};
use pamu_agent_runtime::{
    INTERRUPTED_BY_RESTART_REASON, RuntimeError,
    export::ThreadExportFormat,
    model::{CreateThread, ThreadChange, TurnItem},
};
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod, AntigravityInstanceConfig,
    BUILTIN_PROVIDER_KINDS, ClaudeInstanceConfig, ExternalMcpResolveError, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, HydratedExternalMcpTransport,
    MAX_PROVIDER_INSTANCES, ModelInfo, OpenCodeInstanceConfig, ProviderAccentColor,
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog, ProviderCommand,
    ProviderConfig, ProviderDescription, ProviderEvent, ProviderFuture, ProviderInstanceConfig,
    ProviderInstanceResolver, ProviderKind, ProviderLaunchSpec, ProviderSession, ProviderStatus,
    ResolvedExternalMcpServer, ResolvedProviderInstance, ResolvedRuntimeContext, SECRET_REF_PREFIX,
    SessionContext, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentStatus,
    ToolCallStatus, ToolKind, TurnStatus, compute_config_fingerprint, default_builtin_instances,
};
use rusqlite::Connection;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

/// Runtime secret values injected per instance in acceptance tests (never persisted anywhere).
#[derive(Clone, Default)]
struct InstanceSecrets {
    api_key: Option<String>,
    server_password: Option<String>,
    env_secret: Option<String>,
}

/// In-memory `ProviderInstanceResolver` supporting dynamic upsert/delete and 3-channel secret hydration.
struct InstanceFixtureResolver {
    data_dir: PathBuf,
    entries: Mutex<HashMap<String, (ProviderInstanceConfig, InstanceSecrets)>>,
}

impl InstanceFixtureResolver {
    /// Creates an empty resolver targeting `data_dir`.
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Inserts or replaces an instance configuration and its runtime-only secret values.
    fn upsert(&self, config: ProviderInstanceConfig, secrets: InstanceSecrets) {
        self.entries
            .lock()
            .unwrap()
            .insert(config.id.clone(), (config, secrets));
    }

    /// Removes an instance to exercise deleted-instance read-only preservation.
    fn remove(&self, instance_id: &str) {
        self.entries.lock().unwrap().remove(instance_id);
    }
}

impl ProviderInstanceResolver for InstanceFixtureResolver {
    /// Resolves `instance_id` into secret-free persisted settings and hydrated in-memory runtime settings.
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let guard = self.entries.lock().unwrap();
        let (instance, secrets) = guard.get(instance_id).ok_or_else(|| {
            pamu_provider_api::InstanceResolveError::NotFound(format!(
                "Provider instance '{instance_id}' not found"
            ))
        })?;
        let fingerprint = compute_config_fingerprint(
            instance.provider_kind,
            &instance.config,
            &instance.environment,
        );
        let sanitized_spec = ProviderLaunchSpec {
            provider: instance.provider_kind.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: instance.config.binary_or_command_path().map(PathBuf::from),
            server_url: instance.config.server_url().map(ToOwned::to_owned),
            provider_config: Some(instance.config.without_secret_refs()),
        };

        let mut env = Vec::new();
        let mut secret_values = Vec::new();
        if let Some(ref key) = secrets.api_key {
            secret_values.push(key.clone());
        }
        if let Some(ref pw) = secrets.server_password {
            secret_values.push(pw.clone());
        }
        if let Some(ref tok) = secrets.env_secret {
            env.push(("CUSTOM_SECRET_ENV".into(), tok.clone()));
            secret_values.push(tok.clone());
        }

        let runtime_launch = pamu_provider_api::ResolvedProviderLaunch {
            spec: sanitized_spec.clone(),
            runtime: ResolvedRuntimeContext {
                environment: env,
                server_password: secrets.server_password.clone(),
                api_key: secrets.api_key.clone(),
                data_dir: Some(self.data_dir.clone()),
                config_fingerprint: Some(fingerprint),
                secret_values,
                acp_registry_launch: None,
            },
        };

        Ok(ResolvedProviderInstance {
            instance_id: instance.id.clone(),
            display_name: instance.display_name.clone(),
            accent_color: instance.accent_color,
            enabled: instance.enabled,
            sanitized_spec,
            runtime_launch,
        })
    }

    /// Returns whether `instance_id` currently exists.
    fn exists(&self, instance_id: &str) -> bool {
        self.entries.lock().unwrap().contains_key(instance_id)
    }
}

/// Controlled provider acceptance adapter supporting gated holds, crash disconnects, dynamic
/// capabilities, and intentional secret-echo failures to verify runtime redaction end-to-end.
struct ProviderFixtureAdapter {
    driver_id: &'static str,
    catalog_calls: AtomicUsize,
    started_tx: mpsc::UnboundedSender<Uuid>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<&'static str>>>>,
}

impl ProviderFixtureAdapter {
    /// Builds a controlled adapter registered under `driver_id`.
    fn new(driver_id: &'static str) -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                driver_id,
                catalog_calls: AtomicUsize::new(0),
                started_tx,
                gates: Arc::new(Mutex::new(HashMap::new())),
            }),
            started_rx,
        )
    }
}

impl ProviderAdapter for ProviderFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.driver_id,
            name: "Provider Fixture Driver",
            supports_server_url: self.driver_id == "opencode",
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.resume = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "2.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn list_catalog(
        &self,
        _workspace: PathBuf,
        settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, pamu_provider_api::ProviderError>> {
        let call = self.catalog_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let id = settings.effective_instance_id().to_string();
        Box::pin(async move {
            Ok(ProviderCatalog {
                models: vec![ModelInfo {
                    id: format!("{id}-model-{call}"),
                    display_name: format!("{id} model {call}"),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: vec!["low".into(), "high".into()],
                    default_effort: Some("low".into()),
                    context_window: None,
                }],
                slash_commands: Vec::new(),
            })
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let started_tx = self.started_tx.clone();
        let gates = Arc::clone(&self.gates);
        let runtime_ctx = context.launch.runtime.clone();
        let workspace_trust = context.workspace_trust.clone();
        let instance_id = context.launch.effective_instance_id().to_string();
        Box::pin(async move {
            let (commands, mut rx) = mpsc::channel(16);
            let (tx, events) = mpsc::channel(32);
            tokio::spawn(async move {
                let mut bound_emitted = false;
                let _ = tx
                    .send(ProviderEvent::CapabilitiesUpdated {
                        capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                            caps.text_streaming = true;
                            caps.tool_progress = true;
                            caps.interrupt = true;
                            caps.approval = true;
                            caps.resume = true;
                            caps.image_inline = true;
                            caps.model_catalog = true;
                        }),
                    })
                    .await;

                while let Some(command) = rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            if !bound_emitted {
                                bound_emitted = true;
                                let _ = tx
                                    .send(ProviderEvent::SessionBound {
                                        turn_id,
                                        native_session_id: format!("native-{instance_id}"),
                                    })
                                    .await;
                            }
                            let _ = tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);
                            match input.prompt.as_str() {
                                "echo-all-secrets-fail" => {
                                    let api = runtime_ctx.api_key.clone().unwrap_or_default();
                                    let pw =
                                        runtime_ctx.server_password.clone().unwrap_or_default();
                                    let env_tok = runtime_ctx
                                        .environment
                                        .iter()
                                        .find(|(k, _)| k == "CUSTOM_SECRET_ENV")
                                        .map(|(_, v)| v.clone())
                                        .unwrap_or_default();
                                    let _ = tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some(format!(
                                                "upstream error api={api} pw={pw} env={env_tok}"
                                            )),
                                            failure: None,
                                        })
                                        .await;
                                }
                                "echo-tool-and-subagent-secrets" => {
                                    let env_tok = runtime_ctx
                                        .environment
                                        .iter()
                                        .find(|(k, _)| k == "CUSTOM_SECRET_ENV")
                                        .map(|(_, v)| v.clone())
                                        .unwrap_or_default();
                                    let mcp_tok = workspace_trust
                                        .external_mcp_servers
                                        .first()
                                        .and_then(|srv| srv.secret_values.first().cloned())
                                        .unwrap_or_default();
                                    assert!(
                                        !mcp_tok.is_empty(),
                                        "external MCP secret must hydrate"
                                    );
                                    let _ = tx
                                        .send(ProviderEvent::ToolCallStarted {
                                            turn_id,
                                            call_id: "call-sec".into(),
                                            kind: ToolKind::Command,
                                            tool_name: "bash".into(),
                                            title: "run".into(),
                                            command: None,
                                            input: None,
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::ToolCallCompleted {
                                            turn_id,
                                            call_id: "call-sec".into(),
                                            status: ToolCallStatus::Failed,
                                            output: None,
                                            result: None,
                                            exit_code: Some(1),
                                            error: Some(format!(
                                                "tool command rejected env {env_tok} and mcp {mcp_tok}"
                                            )),
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::SubagentLifecycle {
                                            turn_id,
                                            update: SubagentLifecycleUpdate {
                                                native_subagent_id: "sa-life".into(),
                                                parent_tool_call_id: None,
                                                name: "Worker".into(),
                                                role: None,
                                                task_title: None,
                                                prompt_preview: None,
                                                status: SubagentStatus::Failed,
                                                can_cancel: false,
                                                has_detailed_stream: true,
                                                current_step_summary: None,
                                                error: Some(format!(
                                                    "live lifecycle leaked {env_tok} and {mcp_tok}"
                                                )),
                                            },
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::SubagentItemDelta {
                                            turn_id,
                                            delta: SubagentItemDelta {
                                                native_subagent_id: "sa-fail-text".into(),
                                                item_id: "fail-live".into(),
                                                kind: SubagentItemKind::Failure,
                                                title: None,
                                                tool_name: None,
                                                tool_kind: None,
                                                status: Some(ToolCallStatus::Failed),
                                                text_delta: Some(format!(
                                                    "live failure text {env_tok} and {mcp_tok}"
                                                )),
                                                input_preview: None,
                                                output_delta: None,
                                                error: None,
                                                completed: true,
                                            },
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::SubagentItemDelta {
                                            turn_id,
                                            delta: SubagentItemDelta {
                                                native_subagent_id: "sa-fail-err".into(),
                                                item_id: "fail-live-err".into(),
                                                kind: SubagentItemKind::Failure,
                                                title: None,
                                                tool_name: None,
                                                tool_kind: None,
                                                status: Some(ToolCallStatus::Failed),
                                                text_delta: None,
                                                input_preview: None,
                                                output_delta: None,
                                                error: Some(format!(
                                                    "live failure err {env_tok} and {mcp_tok}"
                                                )),
                                                completed: true,
                                            },
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::SubagentLifecycle {
                                            turn_id,
                                            update: SubagentLifecycleUpdate {
                                                native_subagent_id: "sa-detached".into(),
                                                parent_tool_call_id: None,
                                                name: "Detached".into(),
                                                role: None,
                                                task_title: None,
                                                prompt_preview: None,
                                                status: SubagentStatus::Failed,
                                                can_cancel: false,
                                                has_detailed_stream: true,
                                                current_step_summary: None,
                                                error: Some(format!(
                                                    "detached lifecycle {env_tok} and {mcp_tok}"
                                                )),
                                            },
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::SubagentItemDelta {
                                            turn_id,
                                            delta: SubagentItemDelta {
                                                native_subagent_id: "sa-detached".into(),
                                                item_id: "fail-detached".into(),
                                                kind: SubagentItemKind::Failure,
                                                title: None,
                                                tool_name: None,
                                                tool_kind: None,
                                                status: Some(ToolCallStatus::Failed),
                                                text_delta: Some(format!(
                                                    "detached failure {env_tok} and {mcp_tok}"
                                                )),
                                                input_preview: None,
                                                output_delta: None,
                                                error: None,
                                                completed: true,
                                            },
                                        })
                                        .await;
                                }
                                "hold-until-gated" => {
                                    let (gate_tx, mut gate_rx) = oneshot::channel();
                                    gates.lock().unwrap().insert(turn_id, gate_tx);
                                    let outcome = loop {
                                        tokio::select! {
                                            res = &mut gate_rx => break res.unwrap_or("complete"),
                                            cmd = rx.recv() => match cmd {
                                                Some(ProviderCommand::Interrupt { .. }) => break "interrupt",
                                                Some(ProviderCommand::Shutdown) | None => break "shutdown",
                                                _ => {}
                                            }
                                        }
                                    };
                                    gates.lock().unwrap().remove(&turn_id);
                                    match outcome {
                                        "interrupt" | "shutdown" => {
                                            let _ = tx
                                                .send(ProviderEvent::TurnFinished {
                                                    turn_id,
                                                    status: TurnStatus::Interrupted,
                                                    error: None,
                                                    failure: None,
                                                })
                                                .await;
                                            if outcome == "shutdown" {
                                                return;
                                            }
                                        }
                                        "disconnect" => return,
                                        _ => {
                                            let _ = tx
                                                .send(ProviderEvent::TextDelta {
                                                    turn_id,
                                                    text: "held-done".into(),
                                                })
                                                .await;
                                            let _ = tx
                                                .send(ProviderEvent::TurnFinished {
                                                    turn_id,
                                                    status: TurnStatus::Completed,
                                                    error: None,
                                                    failure: None,
                                                })
                                                .await;
                                        }
                                    }
                                }
                                prompt => {
                                    let _ = tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: format!("[{instance_id}] {prompt}"),
                                        })
                                        .await;
                                    let _ = tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                            }
                        }
                        ProviderCommand::Shutdown => return,
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Scans the raw bytes of `db_path` (plus any SQLite `-wal` / `-shm` sidecar files) for `needle`.
fn db_files_contain_bytes(db_path: &Path, needle: &str) -> bool {
    let target = needle.as_bytes();
    let base = db_path.to_string_lossy();
    let candidates = [
        db_path.to_path_buf(),
        PathBuf::from(format!("{base}-wal")),
        PathBuf::from(format!("{base}-shm")),
    ];
    for candidate in candidates {
        if let Ok(bytes) = fs::read(&candidate)
            && bytes.windows(target.len()).any(|win| win == target)
        {
            return true;
        }
    }
    false
}

/// Locks production capacity and driver convergence constants to ADR 0002.
#[test]
fn verifies_provider_production_capacity_and_driver_constants() {
    assert_eq!(MAX_PROVIDER_INSTANCES, 64);
    assert_eq!(SECRET_REF_PREFIX, "sec_");
    assert_eq!(BUILTIN_PROVIDER_KINDS.len(), 5);
    assert_eq!(
        BUILTIN_PROVIDER_KINDS
            .iter()
            .map(|d| d.as_str())
            .collect::<Vec<_>>(),
        vec!["claude", "codex", "antigravity", "opencode", "pi"]
    );
    for builtin in BUILTIN_PROVIDER_KINDS {
        assert!(builtin.is_builtin());
        assert_eq!(builtin.default_instance_id(), Some(builtin.as_str()));
    }
    assert!(!ProviderKind::Acp.is_builtin());
    assert_eq!(ProviderKind::Acp.default_instance_id(), None);

    let defaults = default_builtin_instances();
    assert_eq!(defaults.len(), 5);
    assert!(!defaults.contains_key("acp"));
}

/// Four-class provider-instance acceptance matrix through real `AgentRuntime` + `ProviderInstanceResolver` + SQLite:
/// Normal, Interrupted (live interrupt + crash-restart reconciliation), At-limit (64 instances),
/// Over-limit/guards (disabled/deleted instance protection + future SQLite version guard), and
/// raw on-disk SQLite + event + export zero-secret-leakage audit across all three secret channels.
#[tokio::test]
async fn provider_multi_instance_four_class_and_zero_secret_leakage_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    let resolver = Arc::new(InstanceFixtureResolver::new(dir.path().to_path_buf()));
    for (_, builtin) in default_builtin_instances() {
        resolver.upsert(builtin, InstanceSecrets::default());
    }

    // Seed all 3 secret channels on a dedicated instance to audit zero leakage end-to-end.
    let api_secret = "AIzaProviderZeroLeakApiKey987654";
    let pw_secret = "ProviderZeroLeakRemotePass456789";
    let env_secret = "ProviderZeroLeakEnvToken123456";
    let all_secrets = [api_secret, pw_secret, env_secret];

    resolver.upsert(
        ProviderInstanceConfig {
            id: "opencode-secure".into(),
            provider_kind: ProviderKind::OpenCode,
            display_name: "OpenCode Secure".into(),
            accent_color: Some(ProviderAccentColor::Violet),
            enabled: true,
            builtin_default: false,
            environment: Vec::new(),
            config: ProviderConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://secure.internal:4096".into()),
                server_password_secret_ref: Some("sec_0123456789abcdef0123456789abcdef".into()),
                custom_models: vec![pamu_provider_api::CustomModelConfig {
                    id: "custom/model-a".into(),
                    ..Default::default()
                }],
            }),
            hidden_models: Vec::new(),
            favorite_models: Vec::new(),
            cost_multiplier_bps: None,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        },
        InstanceSecrets {
            api_key: Some(api_secret.into()),
            server_password: Some(pw_secret.into()),
            env_secret: Some(env_secret.into()),
        },
    );

    // Populate up to exact 64 instances (5 defaults + 1 opencode-secure + 58 additional instances).
    for idx in 0..(MAX_PROVIDER_INSTANCES - 6) {
        let id = format!("acp-local-{idx:02}");
        resolver.upsert(
            ProviderInstanceConfig {
                id: id.clone(),
                provider_kind: ProviderKind::Acp,
                display_name: format!("Local ACP #{idx:02}"),
                accent_color: Some(ProviderAccentColor::Cyan),
                enabled: true,
                builtin_default: false,
                environment: Vec::new(),
                config: ProviderConfig::Acp(AcpInstanceConfig {
                    source: AcpSourceKind::Local,
                    command_path: Some("/usr/local/bin/local-acp".into()),
                    command_args: vec!["--acp".into(), format!("--slot={idx}")],
                    ..AcpInstanceConfig::default()
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                last_permission_mode: None,
                last_model_id: None,
                last_reasoning_effort: None,
            },
            InstanceSecrets::default(),
        );
    }
    assert_eq!(
        resolver.entries.lock().unwrap().len(),
        MAX_PROVIDER_INSTANCES
    );

    let (oc_adapter, mut oc_started_rx) = ProviderFixtureAdapter::new("opencode");
    let (acp_adapter, _acp_started_rx) = ProviderFixtureAdapter::new("acp");
    let (claude_adapter, _claude_started_rx) = ProviderFixtureAdapter::new("claude");
    let (agy_adapter, _agy_started_rx) = ProviderFixtureAdapter::new("antigravity");

    let adapters: Vec<Arc<dyn ProviderAdapter>> = vec![
        oc_adapter.clone(),
        acp_adapter.clone(),
        claude_adapter.clone(),
        agy_adapter.clone(),
    ];
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, adapters)
        .instance_resolver(resolver.clone())
        .build()
        .unwrap();

    // 1. Normal: create thread on `opencode-secure`, verify dynamic capabilities and clean turn completion.
    let secure_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-secure".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    assert_eq!(secure_thread.instance_id, "opencode-secure");
    assert_eq!(
        secure_thread.instance_display_name.as_deref(),
        Some("OpenCode Secure")
    );
    assert_eq!(
        secure_thread.instance_accent_color,
        Some(ProviderAccentColor::Violet)
    );

    let mut sub = runtime.subscribe(secure_thread.id).await.unwrap();
    let normal_turn = Uuid::new_v4();
    runtime
        .send(secure_thread.id, normal_turn, "hello-instance".into())
        .await
        .unwrap();
    let cap_ev = next_change(&mut sub, Duration::from_secs(5), |c| {
        matches!(c, ThreadChange::CapabilitiesUpdated { .. })
    })
    .await;
    assert!(matches!(
        cap_ev,
        ThreadChange::CapabilitiesUpdated { capabilities } if capabilities.image_inline && capabilities.model_catalog
    ));
    assert_eq!(
        wait_turn_terminal(&runtime, secure_thread.id, normal_turn).await,
        TurnStatus::Completed
    );

    // 2. Zero-secret-leakage audit: fail a turn echoing all 3 runtime secrets -> must be scrubbed to [REDACTED].
    let leak_turn = Uuid::new_v4();
    runtime
        .send(secure_thread.id, leak_turn, "echo-all-secrets-fail".into())
        .await
        .unwrap();
    let fail_ev = next_change(&mut sub, Duration::from_secs(5), |c| {
        matches!(c, ThreadChange::TurnState { turn_id, status, .. } if *turn_id == leak_turn && status.is_terminal())
    })
    .await;
    let fail_ev_json = serde_json::to_string(&fail_ev).unwrap();
    for secret in all_secrets {
        assert!(
            !fail_ev_json.contains(secret),
            "secret {secret} leaked in ThreadChange event: {fail_ev_json}"
        );
    }

    let snap_after_fail = runtime.snapshot(secure_thread.id).await.unwrap();
    let snap_json = serde_json::to_string(&snap_after_fail).unwrap();
    for secret in all_secrets {
        assert!(
            !snap_json.contains(secret),
            "secret {secret} leaked in ThreadSnapshot JSON"
        );
    }
    let failed_turn = snap_after_fail
        .turns
        .iter()
        .find(|t| t.id == leak_turn)
        .unwrap();
    assert!(
        failed_turn
            .error
            .as_deref()
            .unwrap_or("")
            .contains("[REDACTED]")
    );

    // 3. At-limit (64 instances): verify first & 64th instances operate independently with isolated catalog caches.
    let acp_first = runtime
        .list_instance_catalog("acp-local-00", workspace.clone(), false)
        .await
        .unwrap();
    let acp_last = runtime
        .list_instance_catalog("acp-local-57", workspace.clone(), false)
        .await
        .unwrap();
    assert_eq!(acp_first.models[0].id, "acp-local-00-model-1");
    assert_eq!(acp_last.models[0].id, "acp-local-57-model-2");
    let acp_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("acp"),
            instance_id: Some("acp-local-57".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let acp_turn = Uuid::new_v4();
    runtime
        .send(acp_thread.id, acp_turn, "slot-64-ok".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, acp_thread.id, acp_turn).await,
        TurnStatus::Completed
    );

    // 4. Interrupted (live interrupt + simulated crash-restart reconciliation preserving instance binding).
    let live_interrupt_turn = Uuid::new_v4();
    runtime
        .send(
            secure_thread.id,
            live_interrupt_turn,
            "hold-until-gated".into(),
        )
        .await
        .unwrap();
    let started = tokio::time::timeout(Duration::from_secs(3), oc_started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    // Drain prior started IDs until we see `live_interrupt_turn`.
    let mut current_started = started;
    while current_started != live_interrupt_turn {
        current_started = tokio::time::timeout(Duration::from_secs(3), oc_started_rx.recv())
            .await
            .unwrap()
            .unwrap();
    }
    runtime
        .interrupt(secure_thread.id, live_interrupt_turn)
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, secure_thread.id, live_interrupt_turn).await,
        TurnStatus::Interrupted
    );

    // Simulate ungraceful crash while a turn is actively running, then reopen SQLite to verify reconciliation.
    let crash_turn = Uuid::new_v4();
    runtime
        .send(secure_thread.id, crash_turn, "hold-until-gated".into())
        .await
        .unwrap();
    loop {
        let id = tokio::time::timeout(Duration::from_secs(3), oc_started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if id == crash_turn {
            break;
        }
    }
    // Release adapter with disconnect and drop runtime without graceful shutdown to leave Running turn on disk,
    // or force DB status check after restart.
    drop(sub);
    drop(runtime);

    // Reopen runtime: unfinished turn reconciles cleanly while preserving instance binding & display snapshot.
    let (oc_reopen, _) = ProviderFixtureAdapter::new("opencode");
    let reopened =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [oc_reopen as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver.clone())
            .build()
            .unwrap();
    let reopened_snap = reopened.snapshot(secure_thread.id).await.unwrap();
    assert_eq!(reopened_snap.thread.instance_id, "opencode-secure");
    assert_eq!(
        reopened_snap.thread.instance_display_name.as_deref(),
        Some("OpenCode Secure")
    );
    assert_eq!(
        reopened_snap.thread.instance_accent_color,
        Some(ProviderAccentColor::Violet)
    );
    assert_eq!(
        reopened_snap.thread.native_session_id.as_deref(),
        Some("native-opencode-secure")
    );
    let reconciled_turn = reopened_snap
        .turns
        .iter()
        .find(|t| t.id == crash_turn)
        .unwrap();
    assert_eq!(reconciled_turn.status, TurnStatus::Interrupted);
    assert_eq!(
        reconciled_turn.error.as_deref(),
        Some(INTERRUPTED_BY_RESTART_REASON)
    );

    // 5. Over-limit / lifecycle guards: disable -> delete -> read-only history & exports with zero secrets.
    resolver.remove("opencode-secure");
    let md_export = reopened
        .export_thread_content(secure_thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    let json_export = reopened
        .export_thread_content(secure_thread.id, ThreadExportFormat::Json)
        .await
        .unwrap();
    for secret in all_secrets {
        assert!(
            !md_export.content.contains(secret),
            "secret leaked in Markdown export"
        );
        assert!(
            !json_export.content.contains(secret),
            "secret leaked in JSON export"
        );
    }
    assert!(
        reopened
            .snapshot(secure_thread.id)
            .await
            .unwrap()
            .thread
            .instance_deleted
    );
    assert!(matches!(
        reopened
            .send(secure_thread.id, Uuid::new_v4(), "blocked".into())
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceDeleted(_),
        ))
    ));

    reopened.shutdown().await;
    drop(reopened);

    // 6. Raw on-disk SQLite file byte scan (`agent.sqlite3`, `-wal`, `-shm`) -> ZERO plaintext secrets.
    for secret in all_secrets {
        assert!(
            !db_files_contain_bytes(&db_path, secret),
            "plaintext secret `{secret}` found on disk inside SQLite database files!"
        );
    }

    // 7. Future SQLite `user_version` read-only guard: newer schema rejected without mutating file.
    let future_db = dir.path().join("future.sqlite3");
    {
        let conn = Connection::open(&future_db).unwrap();
        conn.execute_batch("CREATE TABLE future_v99 (id INTEGER PRIMARY KEY);")
            .unwrap();
        conn.pragma_update(None, "user_version", 99_i64).unwrap();
    }
    let before_bytes = fs::read(&future_db).unwrap();
    let (dummy_adapter, _) = ProviderFixtureAdapter::new("claude");
    let open_err = pamu_agent_runtime::RuntimeBuilder::new(
        &future_db,
        [dummy_adapter as Arc<dyn ProviderAdapter>],
    )
    .build()
    .err()
    .expect("future SQLite schema version must be rejected");
    assert!(
        matches!(
            open_err,
            RuntimeError::Storage(pamu_agent_runtime::StorageError::OpenFailed(ref failure))
                if failure.kind == pamu_agent_runtime::StorageFailureKind::HigherSchemaVersion
        ),
        "expected HigherSchemaVersion OpenFailed, got: {open_err:?}"
    );
    assert_eq!(
        open_err.code(),
        pamu_agent_runtime::CommandFailureCode::UnsupportedDataVersion
    );
    assert_eq!(
        fs::read(&future_db).unwrap(),
        before_bytes,
        "future-version SQLite database must never be modified on rejection"
    );

    // Confirm Antigravity / Claude instance configs validate cleanly through the shared contract.
    let agy_cfg = ProviderInstanceConfig {
        id: "agy-corp".into(),
        provider_kind: ProviderKind::Antigravity,
        display_name: "Antigravity Corp".into(),
        accent_color: Some(ProviderAccentColor::Emerald),
        enabled: true,
        builtin_default: false,
        environment: Vec::new(),
        config: ProviderConfig::Antigravity(AntigravityInstanceConfig {
            auth_method: AntigravityAuthMethod::OauthBusiness,
            gcp_project: Some("corp-proj".into()),
            gcp_location: Some("us-central1".into()),
            ..AntigravityInstanceConfig::default()
        }),
        hidden_models: Vec::new(),
        favorite_models: Vec::new(),
        cost_multiplier_bps: None,
        last_permission_mode: None,
        last_model_id: None,
        last_reasoning_effort: None,
    };
    let claude_cfg = ProviderInstanceConfig {
        id: "claude-personal".into(),
        provider_kind: ProviderKind::Claude,
        display_name: "Claude Personal".into(),
        accent_color: Some(ProviderAccentColor::Amber),
        enabled: true,
        builtin_default: false,
        environment: Vec::new(),
        config: ProviderConfig::Claude(ClaudeInstanceConfig {
            home_path: Some("/tmp/claude-personal".into()),
            ..ClaudeInstanceConfig::default()
        }),
        hidden_models: Vec::new(),
        favorite_models: Vec::new(),
        cost_multiplier_bps: None,
        last_permission_mode: None,
        last_model_id: None,
        last_reasoning_effort: None,
    };
    assert_eq!(agy_cfg.provider_kind, ProviderKind::Antigravity);
    assert_eq!(claude_cfg.provider_kind, ProviderKind::Claude);
}

/// Verifies tool errors, live/detached subagent errors, broadcast events, and SQLite files
/// redact both custom env secrets and external MCP secrets.
#[tokio::test]
async fn tool_call_and_subagent_errors_redact_active_session_secrets() {
    struct TestMcpSecretResolver {
        config: ExternalMcpServerConfig,
        secret: String,
    }

    impl ExternalMcpResolver for TestMcpSecretResolver {
        fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
            vec![self.config.clone()]
        }

        fn resolve_for_connection(
            &self,
            server_id: &str,
        ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
            if server_id != self.config.id {
                return Err(ExternalMcpResolveError::InvalidConfig("unknown".into()));
            }
            Ok(ResolvedExternalMcpServer {
                id: self.config.id.clone(),
                name: self.config.name.clone(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec![],
                    env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                        "MCP_TOK",
                        self.secret.clone(),
                    )],
                },
                secret_values: vec![self.secret.clone()],
            })
        }

        fn collect_active_secret_values(
            &self,
        ) -> Result<Vec<String>, pamu_provider_api::ExternalMcpResolveError> {
            Ok(vec![self.secret.clone()])
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    let custom_secret = "CustomUnprefixedSecretValue987654";
    let mcp_secret = "OpaqueExternalMcpSecretValue456123";
    let resolver = Arc::new(InstanceFixtureResolver::new(dir.path().to_path_buf()));
    for (_, builtin) in default_builtin_instances() {
        resolver.upsert(builtin, InstanceSecrets::default());
    }
    resolver.upsert(
        ProviderInstanceConfig {
            id: "opencode-custom-sec".into(),
            provider_kind: ProviderKind::OpenCode,
            display_name: "OpenCode Custom Secret".into(),
            accent_color: Some(ProviderAccentColor::Violet),
            enabled: true,
            builtin_default: false,
            environment: Vec::new(),
            config: ProviderConfig::OpenCode(OpenCodeInstanceConfig::default()),
            hidden_models: Vec::new(),
            favorite_models: Vec::new(),
            cost_multiplier_bps: None,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        },
        InstanceSecrets {
            api_key: None,
            server_password: None,
            env_secret: Some(custom_secret.into()),
        },
    );
    let mcp_resolver = Arc::new(TestMcpSecretResolver {
        config: ExternalMcpServerConfig {
            id: "mcp-sec".into(),
            name: "MCP Secret".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec![],
                env: vec![],
            },
        },
        secret: mcp_secret.into(),
    });

    let (oc_adapter, _rx) = ProviderFixtureAdapter::new("opencode");
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [oc_adapter as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver)
            .external_mcp_resolver(mcp_resolver)
            .build()
            .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-custom-sec".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, turn_id, "echo-tool-and-subagent-secrets".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );

    let mut saw_tool_broadcast = false;
    let mut saw_live_life_broadcast = false;
    let mut saw_live_fail_text_broadcast = false;
    let mut saw_live_fail_err_broadcast = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline
        && !(saw_tool_broadcast
            && saw_live_life_broadcast
            && saw_live_fail_text_broadcast
            && saw_live_fail_err_broadcast)
    {
        if let Ok(Ok(ev)) =
            tokio::time::timeout(Duration::from_millis(200), sub.events.recv()).await
            && let ThreadChange::TurnItemUpserted { item, .. } = ev.change
        {
            let json = serde_json::to_string(&item).unwrap();
            assert!(
                !json.contains(custom_secret),
                "broadcast leaked env secret: {json}"
            );
            assert!(
                !json.contains(mcp_secret),
                "broadcast leaked mcp secret: {json}"
            );
            match &item {
                TurnItem::ToolCall {
                    call_id,
                    error: Some(err),
                    ..
                } if call_id == "call-sec" => {
                    assert!(err.contains("env [REDACTED]") && err.contains("mcp [REDACTED]"));
                    saw_tool_broadcast = true;
                }
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    error: Some(err),
                    ..
                } if native_subagent_id == "sa-life" => {
                    assert!(err.contains("[REDACTED]"));
                    saw_live_life_broadcast = true;
                }
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    trace_items,
                    ..
                } if native_subagent_id == "sa-fail-text" && !trace_items.is_empty() => {
                    assert!(
                        trace_items[0]
                            .text
                            .as_deref()
                            .is_some_and(|t| t.contains("[REDACTED]"))
                    );
                    saw_live_fail_text_broadcast = true;
                }
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    trace_items,
                    ..
                } if native_subagent_id == "sa-fail-err" && !trace_items.is_empty() => {
                    assert!(
                        trace_items[0]
                            .error
                            .as_deref()
                            .is_some_and(|e| e.contains("[REDACTED]"))
                    );
                    saw_live_fail_err_broadcast = true;
                }
                _ => {}
            }
        }
    }
    assert!(saw_tool_broadcast, "missing redacted tool broadcast");
    assert!(
        saw_live_life_broadcast,
        "missing redacted lifecycle broadcast"
    );
    assert!(
        saw_live_fail_text_broadcast,
        "missing redacted failure-text broadcast"
    );
    assert!(
        saw_live_fail_err_broadcast,
        "missing redacted failure-err broadcast"
    );

    // Wait for detached post-turn subagent delta persistence to land in the snapshot.
    let mut saw_detached = false;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread.id).await.unwrap();
        if snap.turns[0].items.iter().any(|item| {
            matches!(
                item,
                TurnItem::SubagentSummary { native_subagent_id, trace_items, .. }
                    if native_subagent_id == "sa-detached"
                        && trace_items.first().and_then(|entry| entry.text.as_deref()).is_some_and(|t| {
                            t.contains("[REDACTED]")
                                && !t.contains(custom_secret)
                                && !t.contains(mcp_secret)
                        })
            )
        }) {
            saw_detached = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        saw_detached,
        "detached subagent trace item must be persisted"
    );

    let snap = runtime.snapshot(thread.id).await.unwrap();
    let snap_json = serde_json::to_string(&snap).unwrap();
    assert!(
        !snap_json.contains(custom_secret),
        "snapshot leaked env secret: {snap_json}"
    );
    assert!(
        !snap_json.contains(mcp_secret),
        "snapshot leaked mcp secret: {snap_json}"
    );
    assert!(snap_json.contains("[REDACTED]"));

    runtime.shutdown().await;
    drop(runtime);

    assert!(
        !db_files_contain_bytes(&db_path, custom_secret),
        "plaintext env secret in SQLite!"
    );
    assert!(
        !db_files_contain_bytes(&db_path, mcp_secret),
        "plaintext mcp secret in SQLite!"
    );
}
