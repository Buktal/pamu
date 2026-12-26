//! Agent Marketplace cross-layer acceptance tests:
//! 1. Live-shaped official ACP Registry v1.0.0 schema validation: exact 6 built-in bridges
//!    (`claude-acp`, `codex-acp`, `antigravity-acp`, `opencode`, `opencode-v2`, `pi-acp`)
//!    deduplicated cleanly alongside `npx`, `uvx`, and `windows-x86_64` `binary` distributions.
//! 2. End-to-end ACP Registry `env_var` secret zero-leakage (`[REDACTED]`) across
//!    `AgentRuntime::authenticate_provider_instance`, failed turn events, on-disk SQLite bytes
//!    (`agent.sqlite3` + `-wal`/`-shm`), thread exports, and offline `DiagnosticBundle` `.zip` archives.
//! 3. Marketplace capacity upper-bound constants lock.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{fs, io::Read, path::Path, sync::Arc};

use common::wait_turn_terminal;
use pamu_agent_runtime::{
    diagnostics_bundle::{
        DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleInput,
        DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
    },
    export::ThreadExportFormat,
    host_contracts::{
        ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_MAX_AGENTS, ACP_REGISTRY_MAX_BYTES,
        MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_PROBE_MAX_CONCURRENCY,
    },
    marketplace::{parse_and_validate_registry_for_targets, registry_executable_candidates},
    model::CreateThread,
    redaction::REDACTED_MARKER,
};
use pamu_provider_api::{
    AcpAuthMethodInfo, AcpAuthMethodKind, AcpDistributionKind, AcpInstanceConfig, AcpSourceKind,
    MAX_PROVIDER_INSTANCES, PermissionMode, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderConfig, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderInstanceResolver, ProviderLaunchSpec, ProviderSession, ProviderStatus,
    ResolvedProviderInstance, ResolvedRuntimeContext, SessionContext, TurnInput, TurnStatus,
};
use tempfile::tempdir;
use tokio::sync::mpsc;
use uuid::Uuid;

const ENV_VAR_SECRET: &str = "sk-marketplace-acp-env-secret-DO-NOT-LEAK-987654";

struct LeakingAcpMockAdapter;

impl ProviderAdapter for LeakingAcpMockAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "acp",
            name: "Generic ACP",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::Available {
                version: "1.5.0".into(),
                executable_path: Some("/usr/local/bin/goose".into()),
                auth: ProviderAuthStatus::Unauthenticated {
                    detail: Some("Sign in required".into()),
                },
                diagnostics: None,
                capabilities: None,
                auth_methods: Some(vec![AcpAuthMethodInfo {
                    id: "api-key".into(),
                    name: "API Key".into(),
                    description: Some("Authenticate with env var".into()),
                    kind: AcpAuthMethodKind::EnvVar,
                    env_var_name: Some("GOOSE_API_KEY".into()),
                    command_hint: None,
                    terminal_command: None,
                    terminal_args: None,
                }]),
            }
        })
    }

    fn authenticate(
        &self,
        _method_id: String,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderAuthStatus, pamu_provider_api::ProviderError>> {
        Box::pin(async {
            Err(pamu_provider_api::ProviderError::AuthFailed(format!(
                "upstream rejected token {ENV_VAR_SECRET} with HTTP 401"
            )))
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(8);
            let (ev_tx, ev_rx) = mpsc::channel(8);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Failed,
                                    error: Some(format!(
                                        "provider stderr leaked secret {ENV_VAR_SECRET}"
                                    )),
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

struct AcpSecretResolver {
    data_dir: std::path::PathBuf,
}

impl ProviderInstanceResolver for AcpSecretResolver {
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let provider_config = ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Registry,
            agent_id: Some("goose".into()),
            command_path: Some("/usr/local/bin/goose".into()),
            command_args: vec![],
            auth_method_id: Some("api-key".into()),
            distribution: Some(AcpDistributionKind::Npx),
            custom_models: vec![],
        });

        let sanitized_spec = ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some(instance_id.to_string()),
            executable_path: Some("/usr/local/bin/goose".into()),
            server_url: None,
            provider_config: Some(provider_config),
        };
        let runtime_launch = pamu_provider_api::ResolvedProviderLaunch {
            spec: sanitized_spec.clone(),
            runtime: ResolvedRuntimeContext {
                data_dir: Some(self.data_dir.clone()),
                environment: vec![("GOOSE_API_KEY".to_string(), ENV_VAR_SECRET.to_string())],
                secret_values: vec![ENV_VAR_SECRET.to_string()],
                api_key: None,
                server_password: None,
                config_fingerprint: Some("marketplace-goose-v1".into()),
                acp_registry_launch: None,
            },
        };

        Ok(ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: "Goose Agent".to_string(),
            accent_color: None,
            enabled: true,
            sanitized_spec,
            runtime_launch,
        })
    }
}

/// Scans an on-disk file (if present) and asserts it contains zero occurrences of `needle`.
fn assert_file_zero_leak(path: &Path, needle: &str) {
    if let Ok(bytes) = fs::read(path) {
        let content = String::from_utf8_lossy(&bytes);
        assert!(
            !content.contains(needle),
            "plaintext secret leaked into {}",
            path.display()
        );
    }
}

#[test]
fn live_shaped_official_acp_registry_v1_validates_all_distributions_and_dedups_all_six_builtin_bridges()
 {
    // Lock Marketplace explicit upper-bound constants against regressions.
    assert_eq!(ACP_REGISTRY_MAX_BYTES, 1024 * 1024);
    assert_eq!(ACP_REGISTRY_MAX_AGENTS, 512);
    assert_eq!(MARKETPLACE_CACHE_TTL_MS, 600_000);
    assert_eq!(MARKETPLACE_PROBE_MAX_CONCURRENCY, 6);
    assert_eq!(MAX_PROVIDER_INSTANCES, 64);

    let payload = serde_json::json!({
        "version": "1.0.0",
        "agents": [
            {
                "id": "claude-acp",
                "name": "Claude Agent",
                "version": "0.115.0",
                "description": "Official bridge",
                "distribution": { "npx": { "package": "@agentclientprotocol/claude-agent-acp@0.115.0" } }
            },
            {
                "id": "codex-acp",
                "name": "Codex",
                "version": "0.13.0",
                "description": "Official bridge",
                "distribution": { "npx": { "package": "@agentclientprotocol/codex-acp@0.13.0" } }
            },
            {
                "id": "antigravity-acp",
                "name": "Google Antigravity",
                "version": "1.5.25",
                "description": "Official bridge",
                "distribution": { "binary": { "windows-x86_64": { "cmd": "./agy.exe", "args": ["acp"] } } }
            },
            {
                "id": "opencode",
                "name": "OpenCode",
                "version": "2.0.0",
                "description": "Official bridge",
                "distribution": { "binary": { "windows-x86_64": { "cmd": "./opencode.exe", "args": ["acp"] } } }
            },
            {
                "id": "opencode-v2",
                "name": "OpenCode (legacy ID)",
                "version": "2.0.0",
                "description": "Official bridge",
                "distribution": { "binary": { "windows-x86_64": { "cmd": "./opencode.exe", "args": ["acp"] } } }
            },
            {
                "id": "pi-acp",
                "name": "pi ACP",
                "version": "0.0.35",
                "description": "Official bridge",
                "distribution": { "npx": { "package": "pi-acp@0.0.35" } }
            },
            {
                "id": "gemini",
                "name": "Gemini CLI",
                "version": "0.72.0",
                "description": "Google Gemini CLI",
                "website": "https://geminicli.com",
                "icon": format!("{ACP_REGISTRY_ICON_PREFIX}registry/v1/latest/gemini.svg"),
                "distribution": { "npx": { "package": "@google/gemini-cli@0.72.0", "args": ["--experimental-acp"] } }
            },
            {
                "id": "fast-agent",
                "name": "fast-agent",
                "version": "0.10.66",
                "description": "Python uvx ACP agent",
                "website": "https://fast-agent.ai",
                "icon": format!("{ACP_REGISTRY_ICON_PREFIX}registry/v1/latest/fast-agent.svg"),
                "distribution": { "uvx": { "package": "fast-agent-acp==0.10.66", "args": ["acp"] } }
            },
            {
                "id": "goose",
                "name": "goose",
                "version": "1.61.1",
                "description": "Pure binary ACP agent",
                "website": "https://block.github.io/goose",
                "icon": format!("{ACP_REGISTRY_ICON_PREFIX}registry/v1/latest/goose.svg"),
                "distribution": {
                    "binary": {
                        "windows-x86_64": {
                            "archive": "https://github.com/block/goose/releases/download/v1.61.1/goose-x86_64-pc-windows-msvc.zip",
                            "cmd": "./goose-package\\goose.exe",
                            "args": ["acp"]
                        }
                    }
                }
            }
        ]
    });

    let bytes = serde_json::to_vec(&payload).expect("serialize live-shaped registry");
    let validated = parse_and_validate_registry_for_targets(&bytes, &["windows-x86_64"])
        .expect("parse live-shaped registry");

    assert_eq!(validated.version, "1.0.0");
    assert_eq!(validated.deduped_builtin_count, 6);
    assert_eq!(validated.skipped_malformed_count, 0);
    assert_eq!(validated.agents.len(), 3);

    let gemini = validated
        .agents
        .iter()
        .find(|e| e.id == "gemini")
        .expect("gemini entry");
    assert_eq!(
        gemini.preferred_distribution,
        Some(AcpDistributionKind::Npx)
    );
    assert_eq!(
        gemini.distribution.npx.as_ref().map(|d| d.package.as_str()),
        Some("@google/gemini-cli")
    );
    assert_eq!(
        gemini
            .distribution
            .npx
            .as_ref()
            .and_then(|d| d.version.as_deref()),
        Some("0.72.0")
    );
    assert!(registry_executable_candidates(gemini).contains(&"gemini".to_string()));

    let fast = validated
        .agents
        .iter()
        .find(|e| e.id == "fast-agent")
        .expect("fast-agent entry");
    assert_eq!(fast.preferred_distribution, Some(AcpDistributionKind::Uvx));
    assert_eq!(
        fast.distribution.uvx.as_ref().map(|d| d.package.as_str()),
        Some("fast-agent-acp")
    );
    assert!(registry_executable_candidates(fast).contains(&"fast-agent".to_string()));

    let goose = validated
        .agents
        .iter()
        .find(|e| e.id == "goose")
        .expect("goose entry");
    assert_eq!(
        goose.preferred_distribution,
        Some(AcpDistributionKind::Binary)
    );
    assert_eq!(
        registry_executable_candidates(goose),
        vec!["goose".to_string()]
    );
}

#[tokio::test]
async fn acp_env_var_secret_is_redacted_across_auth_turn_sqlite_export_and_diagnostic_bundle() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let log_dir = dir.path().join("logs");
    fs::create_dir_all(&log_dir).expect("create logs dir");
    let workspace_dir = dir.path().join("repo");
    fs::create_dir_all(&workspace_dir).expect("create workspace dir");

    let resolver = Arc::new(AcpSecretResolver {
        data_dir: dir.path().to_path_buf(),
    });
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        vec![Arc::new(LeakingAcpMockAdapter) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build()
    .expect("open runtime");

    // 1. Auth error from ACP adapter must scrub the env_var secret cleanly.
    let auth_err = runtime
        .authenticate_provider_instance("acp-goose", "api-key")
        .await
        .expect_err("mock auth should fail");
    let err_text = auth_err.to_string();
    assert!(!err_text.contains(ENV_VAR_SECRET));
    assert!(err_text.contains(REDACTED_MARKER));

    // 2. Failed turn stderr containing the secret must be scrubbed before SQLite persistence and IPC events.
    let ws = runtime
        .register_workspace(workspace_dir.clone())
        .await
        .expect("register workspace");
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            provider: ProviderLaunchSpec::new("acp"),
            instance_id: Some("acp-goose".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread");

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: "trigger secret error".into(),
                permission_mode: PermissionMode::ReadOnly,
                ..TurnInput::default()
            },
        )
        .await
        .expect("send turn");
    let status = wait_turn_terminal(&runtime, thread.id, turn_id).await;
    assert_eq!(status, TurnStatus::Failed);
    let snapshot = runtime
        .subscribe(thread.id)
        .await
        .expect("subscribe")
        .snapshot;
    let stored_error = snapshot
        .turns
        .last()
        .and_then(|t| t.error.clone())
        .unwrap_or_default();
    assert!(!stored_error.contains(ENV_VAR_SECRET));
    assert!(stored_error.contains(REDACTED_MARKER));

    // 3. Exported Markdown & JSON must never contain the secret.
    for format in [ThreadExportFormat::Markdown, ThreadExportFormat::Json] {
        let exported = runtime
            .export_thread_content(thread.id, format)
            .await
            .expect("export thread");
        assert!(!exported.content.contains(ENV_VAR_SECRET));
    }

    // 4. Raw on-disk SQLite files (main db, -wal, -shm) must contain zero secret bytes.
    runtime.shutdown().await;
    assert_file_zero_leak(&db_path, ENV_VAR_SECRET);
    assert_file_zero_leak(&dir.path().join("agent.sqlite3-wal"), ENV_VAR_SECRET);
    assert_file_zero_leak(&dir.path().join("agent.sqlite3-shm"), ENV_VAR_SECRET);

    // 5. Offline DiagnosticBundle `.zip` must redact the env_var secret completely.
    let log_line = format!(
        r#"{{"timestamp_ms":1765000000000,"level":"ERROR","stage":"provider","summary":"acp stderr leaked {ENV_VAR_SECRET}"}}"#
    );
    fs::write(log_dir.join("pamu.log"), format!("{log_line}\n")).expect("write log file");

    let mut zip_buf = std::io::Cursor::new(Vec::new());
    DiagnosticBundleBuilder::write_to(
        DiagnosticBundleInput {
            app_version: "0.1.0".into(),
            run_id: "run-marketplace-audit".into(),
            os: "windows".into(),
            arch: "x86_64".into(),
            packaging: "dev".into(),
            generated_at_ms: 1_765_000_000_000,
            home_dir: None,
            log_dir: Some(log_dir),
            log_failure_id: None,
            workspace_roots: vec![workspace_dir],
            known_secrets: vec![ENV_VAR_SECRET.to_string()],
            settings: DiagnosticSettingsSnapshot {
                version: 5,
                theme: "dark".into(),
                language: "zh-cn".into(),
                window_maximized: Some(false),
                default_provider_instance_id: Some("acp-goose".into()),
                onboarding_dismissed: true,
                terminal_shell: None,
                auto_check_updates: true,
                provider_instance_count: 1,
                ..DiagnosticSettingsSnapshot::default()
            },
            providers: vec![DiagnosticProviderSnapshot {
                id: "acp-goose".into(),
                provider_kind: "acp".into(),
                display_name: "Goose Agent".into(),
                enabled: true,
                builtin_default: false,
                executable_path: Some("/usr/local/bin/goose".into()),
                home_path: None,
                shadow_home_path: None,
                server_url: None,
                auth_method: Some("api-key".into()),
                has_api_key: false,
                has_server_password: false,
                launch_args: vec![],
                custom_models: vec![],
                environment: vec![DiagnosticProviderEnvSnapshot {
                    name: "GOOSE_API_KEY".into(),
                    sensitive: true,
                    configured: true,
                    value: None,
                }],
            }],
            external_mcp_servers: Vec::new(),
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        },
        &mut zip_buf,
    )
    .expect("write diagnostic bundle");

    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(zip_buf.into_inner())).expect("open zip");
    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).expect("zip entry");
        let mut content = String::new();
        entry.read_to_string(&mut content).expect("read zip entry");
        assert!(
            !content.contains(ENV_VAR_SECRET),
            "secret leaked into diagnostic bundle file {:?}",
            entry.name()
        );
    }
}
